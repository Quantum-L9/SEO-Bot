/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * A save that PostgreSQL refuses, on real Postgres and Redis. The database library names every
 * value in its error. None may reach the log, the job table, the queue or an alert.
 */

import { Queue, QueueEvents, Worker } from "bullmq";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../../src/core/database/index.js", async () => {
  const schema = await import("../../src/core/database/schema.js");
  return { schema, getDb: () => live.db, closeDb: async () => {} };
});

const mail = vi.hoisted(() => ({ sent: [] as Array<{ subject: string; html: string }> }));
vi.mock("nodemailer", () => ({
  default: {
    createTransport: () => ({
      sendMail: async (message: { subject: string; html: string }) => void mail.sent.push(message),
    }),
  },
}));

import { clients, jobExecutions } from "../../src/core/database/schema.js";
import { buildLoggerOptions } from "../../src/core/logger.js";
import { Scheduler } from "../../src/core/scheduler.js";
import { NotificationService } from "../../src/services/notifications.js";
import { connect, liveServicesUnavailable, REDIS_URL } from "./services.js";

const skip = await liveServicesUnavailable();
const NAME = `live:failed-save-${process.pid}`;
const QUEUE_NAME = `l9-failed-save-${process.pid}`;

describe.skipIf(skip)("a job whose save fails", () => {
  let ctx: ReturnType<typeof connect>;
  let scheduler: Scheduler;
  const connection = { url: REDIS_URL };
  /** An id that is no uuid: refused by the database with every value in the error. */
  const refusedSave = async () => {
    await ctx.db.insert(clients).values({
      id: "not-a-uuid",
      name: "Stand-in Jane",
      domain: "failed-save.example",
      industry: "roofing",
      posthogApiKey: "phx_STANDIN",
      config: { ownerEmail: "jane@customer.example" },
    });
  };
  const VALUES: ReadonlyArray<[what: string, value: string]> = [
    ["a key", "phx_STANDIN"],
    ["an e-mail address", "jane@customer.example"],
    ["a name", "Jane"],
  ];

  beforeAll(() => {
    // Read once, by the first caller below: an alert needs somewhere to go.
    vi.stubEnv("SMTP_PASSWORD", "stand-in");
    vi.stubEnv("OPERATOR_EMAIL", "operator@example.com");
    ctx = connect();
    live.db = ctx.db;
    scheduler = new Scheduler();
    scheduler.registerHandler(NAME, refusedSave);
  });
  afterAll(async () => {
    await ctx.db.delete(jobExecutions).where(eq(jobExecutions.jobName, NAME));
    await scheduler.stop();
    await ctx.pool.end();
    vi.unstubAllEnvs();
  });

  it("is kept with its statement and cause, and without the values", async () => {
    const queue = new Queue(QUEUE_NAME, { connection });
    const events = new QueueEvents(QUEUE_NAME, { connection });
    const process = (scheduler as unknown as { processJob: (job: unknown) => Promise<void> })
      .processJob;
    const worker = new Worker(QUEUE_NAME, (job) => process.call(scheduler, job), { connection });
    try {
      await events.waitUntilReady();
      const job = await queue.add(NAME, { definition: { name: NAME, clientScoped: false } });
      await expect(job.waitUntilFinished(events, 10_000)).rejects.toThrow(/Failed query/);

      const kept = await queue.getJob(String(job.id));
      const [row] = await ctx.db
        .select()
        .from(jobExecutions)
        .where(eq(jobExecutions.jobName, NAME));
      const stack = kept?.stacktrace?.join("\n") ?? "";
      for (const text of [kept?.failedReason ?? "", stack, row.error ?? ""]) {
        expect(text).toContain('insert into "clients"');
        expect(text).toContain("(cause: 22P02)");
        for (const [, value] of VALUES) expect(text).not.toContain(value);
      }
      expect(stack).toContain("failed-job.live.test.ts");
    } finally {
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });

  it.each(VALUES)(
    "leaves %s out of the log line and out of an alert e-mail",
    async (_what, value) => {
      const thrown = await refusedSave().catch((error: unknown) => error);
      expect(String(thrown)).toContain(value); // the database library really names it

      const lines: string[] = [];
      const logger = pino(buildLoggerOptions({}), {
        write: (line: string) => void lines.push(line),
      });
      logger.error({ err: thrown, reason: (thrown as Error).message }, `failed: ${thrown}`);

      mail.sent = [];
      await new NotificationService().sendAlert({
        title: "Save failed",
        message: (thrown as Error).message,
        severity: "warning",
        data: { reason: String(thrown) },
      });

      expect(mail.sent).toHaveLength(1);
      for (const text of [lines.join(""), JSON.stringify(mail.sent)]) {
        expect(text).toContain("insert into");
        expect(text).not.toContain(value);
      }
    },
  );
});
