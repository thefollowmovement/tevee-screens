ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "width" integer;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "height" integer;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "deleting_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_media_active_idx" ON "jobs" USING btree (coalesce("client_id", ''),("payload" ->> 'mediaId')) WHERE "jobs"."type" IN ('upload_media', 'delete_media') AND "jobs"."status" IN ('pending', 'running', 'waiting');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("type" IN ('prepare_screen', 'upload_media', 'delete_media', 'publish', 'sync_campaign', 'express_broadcast', 'sync', 'reconcile', 'screenshot'));--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_metadata_check" CHECK (("media"."duration_ms" IS NULL OR "media"."duration_ms" >= 0) AND ("media"."width" IS NULL OR "media"."width" > 0) AND ("media"."height" IS NULL OR "media"."height" > 0));