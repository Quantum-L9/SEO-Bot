-- ═══════════════════════════════════════════════════════════════════════════════
-- Paid-advertising results passed on by Advertising-Bot (ADR-0029).
--
-- `signal_id` is the sender's: sha256 over tenant, destination and observation. As the
-- primary key it makes a repeat, or two at once, store one row. `payload_digest` tells
-- a repeat from different content under the same id, which is refused.
--
-- The view is how the rows are read: reports by the operator, and by the agent audience
-- without client, tenant, operation or topic.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS "paid_performance_signals" (
  "signal_id" varchar(71) PRIMARY KEY NOT NULL,
  "client_id" uuid NOT NULL REFERENCES "public"."clients"("id"),
  "tenant_ref" varchar(255) NOT NULL,
  "observation_ref" varchar(255) NOT NULL,
  "operation_id" varchar(255) NOT NULL,
  "topic_ref" varchar(255) NOT NULL,
  "clicks" bigint NOT NULL,
  "conversions" bigint NOT NULL,
  "conversion_evidence" varchar(20) NOT NULL,
  "window_start" timestamp NOT NULL,
  "window_end" timestamp NOT NULL,
  "emitted_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  "payload_digest" varchar(64) NOT NULL,
  "received_at" timestamp NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_paid_performance_signals_client_window"
ON "paid_performance_signals" ("client_id", "window_end");--> statement-breakpoint

CREATE OR REPLACE VIEW "reporting"."paid_performance_signals" AS
SELECT
  p.client_id,
  c.name AS client_name,
  c.domain,
  p.operation_id,
  p.topic_ref,
  p.clicks,
  p.conversions,
  p.conversion_evidence,
  p.window_start,
  p.window_end,
  p.expires_at,
  p.received_at
FROM "public"."paid_performance_signals" p
JOIN "reporting"."clients_safe" c USING (client_id);
