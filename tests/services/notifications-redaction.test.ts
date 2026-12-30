/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

const logged = vi.hoisted(() => [] as Array<{ obj: unknown; msg?: string }>);
const post = vi.hoisted(() => vi.fn());
const settings = vi.hoisted(
  () =>
    ({ TELEGRAM_BOT_TOKEN: "123456:AA-secret_token", TELEGRAM_CHAT_ID: "42" }) as Record<
      string,
      string | undefined
    >,
);

vi.mock("../../src/core/logger.js", () => {
  const record = (obj: unknown, msg?: string) => logged.push({ obj, msg });
  return {
    createModuleLogger: () => ({ info: record, warn: record, error: record, debug: record }),
  };
});
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => settings,
}));
vi.mock("axios", () => ({ default: { post } }));

import { NotificationService } from "../../src/services/notifications.js";

describe("Telegram alerts keep the bot token out of logs", () => {
  it("logs a failed send without the token the request path carries", async () => {
    const failure = new Error(
      "getaddrinfo ENOTFOUND https://api.telegram.org/bot123456:AA-secret_token/sendMessage",
    );
    withProps(failure, {
      config: { url: "https://api.telegram.org/bot123456:AA-secret_token/sendMessage" },
    });
    post.mockRejectedValueOnce(failure);

    await new NotificationService().sendAlert({
      title: "t",
      message: "m",
      severity: "warning",
    } as never);

    // The provider still receives the token where it requires it.
    expect(post.mock.calls[0][0]).toContain("/bot123456:AA-secret_token/");
    const failed = logged.find((entry) => entry.msg === "Failed to send Telegram alert");
    expect(failed).toBeDefined();
    expect(JSON.stringify(failed)).not.toContain("AA-secret_token");
  });
});

describe("an alert that reaches nobody", () => {
  it.each([
    ["no channel at all", {}],
    ["a mail password but no address to write to", { SMTP_PASSWORD: "p" }],
    ["an address but no mail password", { OPERATOR_EMAIL: "operator@example.com" }],
  ])("is logged as that, not as sent: %s", async (_what, set) => {
    logged.length = 0;
    post.mockClear();
    for (const name of Object.keys(settings)) delete settings[name];
    Object.assign(settings, set);

    await new NotificationService().sendAlert({
      title: "Rank Drop",
      message: "m",
      severity: "critical",
    } as never);

    expect(logged).toEqual([
      {
        obj: { title: "Rank Drop", severity: "critical", client: undefined },
        msg: expect.stringMatching(/^Alert reached nobody: set SMTP_PASSWORD and OPERATOR_EMAIL/),
      },
    ]);
    expect(post).not.toHaveBeenCalled();
  });
});
