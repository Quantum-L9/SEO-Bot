/* L9_META
 * layer: test
 * role: infisical_sdk_contract
 * status: active
 */

/**
 * The real `@infisical/sdk`, through the real loader, against a local server.
 *
 * Every other secrets test mocks the loader, and the SDK is imported lazily, so
 * nothing else would notice an SDK that cannot load. That matters because
 * package.json overrides the SDK's zod 3 with this repository's patched zod 4
 * (GHSA-mrhx-c7xc-m3w5), and a boot without secrets fails closed.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { loadSecrets } from "@quantum-l9/infisical-config";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const NAME = "INFISICAL_SDK_TEST_VALUE";
let server: Server;
let siteUrl: string;
let loginStatus = 200;
const seen: Array<{ path: string; authorization?: string; query: URLSearchParams }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seen.push({
      path: `${req.method} ${url.pathname}`,
      authorization: req.headers.authorization,
      query: url.searchParams,
    });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname.endsWith("/universal-auth/login")) {
      return send(loginStatus, loginStatus === 200 ? { accessToken: "issued" } : { message: "no" });
    }
    return send(200, { secrets: [{ secretKey: NAME, secretValue: "from-server" }], imports: [] });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  siteUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  delete process.env[NAME];
  loginStatus = 200;
  seen.length = 0;
});

afterAll(() => new Promise((done) => server.close(done)));

const load = () =>
  loadSecrets({
    clientId: "id",
    clientSecret: "value",
    projectId: "project",
    environment: "test",
    siteUrl,
    required: true,
  });

describe("@infisical/sdk with the overridden zod", () => {
  it("logs in, lists the project's secrets and puts them in the environment", async () => {
    await expect(load()).resolves.toEqual({ loaded: true, injected: 1, source: "infisical" });

    expect(process.env[NAME]).toBe("from-server");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.path).toBe("POST /api/v1/auth/universal-auth/login");
    expect(seen[1]?.path).toMatch(/^GET .*\/secrets/);
    expect(seen[1]?.authorization).toBe("Bearer issued");
    expect(seen[1]?.query.get("environment")).toBe("test");
  });

  it("fails the load when the login is refused", async () => {
    loginStatus = 401;
    await expect(load()).rejects.toThrow(/Infisical secret load failed \(required\)/);
    expect(process.env[NAME]).toBeUndefined();
  });
});
