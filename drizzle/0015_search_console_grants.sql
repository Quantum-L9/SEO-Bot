-- ═══════════════════════════════════════════════════════════════════════════════
-- The consent of a Google user to read one client's Search Console (ADR-0030).
--
-- One row per client. `sealed_refresh_token` is AES-256-GCM under a key from the vault and
-- bound to the client, so neither a dump nor a copied row gives access. No reporting view
-- reads this table.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS "search_console_grants" (
  "client_id" uuid PRIMARY KEY NOT NULL REFERENCES "public"."clients"("id"),
  "sealed_refresh_token" text NOT NULL,
  "granted_at" timestamp NOT NULL,
  "worked_at" timestamp,
  "refused_at" timestamp,
  "alerted_at" timestamp
);
