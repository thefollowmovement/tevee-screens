ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";--> statement-breakpoint
-- Ancien type « express_broadcast » : jamais exécuté (aucun handler), remplacé par « sync_express » (T10a).
DELETE FROM "jobs" WHERE "type" = 'express_broadcast';--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_express_active_idx" ON "jobs" USING btree (coalesce("client_id", ''),("payload" ->> 'broadcastId')) WHERE "jobs"."type" = 'sync_express' AND "jobs"."status" IN ('pending', 'running', 'waiting');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("type" IN ('prepare_screen', 'upload_media', 'delete_media', 'publish', 'sync_campaign', 'sync_express', 'sync', 'reconcile', 'screenshot'));