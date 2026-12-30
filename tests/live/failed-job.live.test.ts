/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * A job whose save PostgreSQL refuses, on real Postgres and Redis. The database library names
 * every value in its error; neither the job table nor the queue may keep one.
 */

import { Queue, QueueEvents, Worker } from "bullmq";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../../src/core/database/index.js", async () => {
  const schema = await import("../../src/core/database/schema.js");
  return { schema, getDb: () => live.db, closeDb: async () => {} };
});

import { clients, jobExecutions } from "../../src/core/database/schema.js";
import { Scheduler } from "../../src/core/scheduler.js";
import { connect, liveServicesUnavailable, REDIS_URL } from "./services.js";

const skip = await liveServicesUnavailable();
const NAME = `live:failed-save-${process.pid}`;
const QUEUE_NAME = `l9-failed-save-${process.pid}`;

describe.skipIf(skip)("a job whose save fails", () => {
  let ctx: ReturnType<typeof connect>;
  let scheduler: Scheduler;
  const connection = { url: REDIS_URL };

  beforeAll(() => {
    ctx = connect();
    live.db = ctx.db;
    scheduler = new Scheduler();
    scheduler.registerHandler(NAME, async () => {
      // An id that is no uuid: refused by the database with every value in the error.
      await ctx.db.insert(clients).values({
        id: "not-a-uuid",
        name: "Stand-in Jane",
        domain: "failed-save.example",
        industry: "roofing",
        posthogApiKey: "phx_STANDIN",
        config: { ownerEmail: "jane@customer.example" },
      });
    });
  });
  afterAll(async () => {
    await ctx.db.delete(jobExecutions).where(eq(jobExecutions.jobName, NAME));
    await scheduler.stop();
    await ctx.pool.end();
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
      for (const text of [kept?.failedReason, kept?.stacktrace.join("\n"), row.error]) {
        expect(text).toContain('insert into "clients"');
        expect(text).toContain("(cause: 22P02)");
        expect(text).not.toMatch(/Jane|customer\.example|phx_STANDIN|failed-save\.example/);
      }
      expect(kept?.stacktrace.join("\n")).toContain("failed-job.live.test.ts");
    } finally {
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
});
