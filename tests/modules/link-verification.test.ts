/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** A backlink is what the other site's page says, read over a real local server. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type LinkReading,
  nextLink,
  readLink,
  type StoredLink,
} from "../../src/modules/link-building/link-verification.js";

type Page = { status?: number; body?: string; type?: string; location?: string };
const pages = new Map<string, Page>();
const asked: Array<{ path: string; agent: string }> = [];
let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    asked.push({ path: request.url ?? "", agent: String(request.headers["user-agent"]) });
    const page = pages.get(request.url ?? "") ?? { status: 404 };
    response.writeHead(page.status ?? 200, {
      "content-type": page.type ?? "text/html; charset=utf-8",
      ...(page.location ? { location: page.location } : {}),
    });
    response.end(page.body ?? "");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((done) => server.close(done)));
beforeEach(() => {
  pages.clear();
  asked.length = 0;
});

const NOW = new Date("2026-12-22T10:00:00.000Z");
const read = (target: string | null = "/guide", path = "/post") =>
  readLink(
    {
      pageUrl: `${origin}${path}`,
      clientHosts: ["client.example", "alias.example"],
      target,
      now: NOW,
    },
    { allowLoopback: true },
  );
const body = (html: string) => pages.set("/post", { body: `<html><body>${html}</body></html>` });

describe("readLink", () => {
  it("finds the link to the meant page, with how it was given, before any other", async () => {
    body(`<a href="https://client.example/">home</a>
      <a rel="UGC nofollow" href="https://www.client.example/guide/?utm_source=x#top"> the <b>guide</b></a>`);
    expect(await read()).toEqual({
      state: "live",
      evidence: {
        page: `${origin}/post`,
        checked_at: NOW.toISOString(),
        href: "https://www.client.example/guide/",
        anchor: "the guide",
        rel: ["nofollow", "ugc"],
        noindex: false,
      },
    });
  });

  it("reads a declared page the same with and without its trailing slash", async () => {
    body('<a href="https://client.example/guide">x</a>');
    expect((await read("/guide/")).state).toBe("live");
  });

  it("keeps a stranger's text storable: no NUL, no half character", async () => {
    body(`<a href="https://client.example/guide">${"x".repeat(199)}😀\u0000</a>`);
    const { anchor } = (await read()).evidence;
    expect(anchor).toBe("x".repeat(199));
  });

  it("calls a link to another page of the client the wrong target", async () => {
    body('<a href="https://alias.example/">x</a>');
    expect((await read()).state).toBe("wrong_target");
    expect((await read(null)).state).toBe("live");
  });

  it.each([
    ["mentions the address without a link", "https://client.example/guide"],
    ["links to a look-alike", '<a href="https://notclient.example/guide">x</a>'],
    [
      "names the client in another site's address",
      '<a href="https://x.example/?u=https://client.example/guide">x</a>',
    ],
    ["has the link in a comment", '<!-- <a href="https://client.example/guide">x</a> -->'],
  ])("is missing when the page %s", async (_why, html) => {
    body(html);
    expect((await read()).state).toBe("missing");
  });

  it.each([
    ["is gone", { status: 410 }, "missing"],
    ["refuses", { status: 403 }, "unverifiable"],
    ["is down", { status: 503 }, "unverifiable"],
    ["is a file", { type: "application/pdf", body: "%PDF" }, "unverifiable"],
    ["is endless", { body: "x".repeat(2_100_000) }, "unverifiable"],
    [
      "leads to another site",
      { status: 301, location: "https://elsewhere.example/" },
      "unverifiable",
    ],
  ] as const)("says what is known when the page %s", async (_why, page, state) => {
    pages.set("/post", page);
    expect((await read()).state).toBe(state);
  });

  it("does not read a page its robots.txt closes, and names no client when it asks", async () => {
    pages.set("/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /post" });
    body('<a href="https://client.example/guide">x</a>');
    expect(await read()).toMatchObject({
      state: "unverifiable",
      evidence: { reason: "robots_disallow" },
    });
    expect(asked.map(({ path }) => path)).toEqual(["/robots.txt"]);
    expect(asked[0].agent).not.toMatch(/client|quantum/i);
  });

  it.each([429, 503])("does not read a page whose robots.txt answers %i", async (status) => {
    pages.set("/robots.txt", { status });
    body('<a href="https://client.example/guide">x</a>');
    expect((await read()).state).toBe("unverifiable");
  });

  it("is not held up by a robots.txt written to do so", async () => {
    const long = `/${"a".repeat(300)}`;
    pages.set("/robots.txt", {
      type: "text/plain",
      body: `User-agent: *\nDisallow: /${"*a".repeat(20)}*Z$`,
    });
    pages.set(long, { body: '<a href="https://client.example/guide">x</a>' });
    const started = performance.now();
    expect((await read("/guide", long)).state).toBe("live");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("asks nothing of a private address", async () => {
    const reading = await readLink({
      pageUrl: `${origin}/post`,
      clientHosts: ["client.example"],
      target: null,
      now: NOW,
    });
    expect(reading.state).toBe("unverifiable");
    expect(asked).toEqual([]);
  });
});

describe("a link over several checks", () => {
  const none: StoredLink = {
    linkState: null,
    linkEvidence: null,
    linkFirstSeen: null,
    linkLastSeen: null,
  };
  const reading = (state: LinkReading["state"], day: number): LinkReading => ({
    state,
    evidence: { page: "p", checked_at: new Date(Date.UTC(2026, 11, day)).toISOString(), rel: [] },
  });
  const over = (...states: LinkReading["state"][]) =>
    states.reduce<StoredLink>((stored, state, n) => nextLink(stored, reading(state, n + 1)), none);

  it("is lost after two misses in a row, and keeps when it was seen", () => {
    expect(over("live", "missing").linkState).toBe("live");
    expect(over("live", "missing", "live", "missing").linkState).toBe("live");
    expect(over("live", "live", "missing", "missing")).toMatchObject({
      linkState: "lost",
      linkFirstSeen: new Date(Date.UTC(2026, 11, 1)),
      linkLastSeen: new Date(Date.UTC(2026, 11, 2)),
    });
  });

  it("is not lost by checks that could not read the page", () => {
    expect(over("live", "unverifiable", "unverifiable", "unverifiable").linkState).toBe("live");
    expect(over("live", "missing", "unverifiable", "missing").linkState).toBe("lost");
  });

  it("comes back with the day it was first seen", () => {
    expect(over("live", "missing", "missing", "live")).toMatchObject({
      linkState: "live",
      linkFirstSeen: new Date(Date.UTC(2026, 11, 1)),
    });
  });

  it("is never lost when it was never seen", () => {
    expect(over("missing", "missing", "missing")).toMatchObject({
      linkState: "missing",
      linkFirstSeen: null,
    });
    expect(over("wrong_target", "missing").linkFirstSeen).toBeNull();
    expect(over("unverifiable").linkState).toBe("unverifiable");
  });
});
