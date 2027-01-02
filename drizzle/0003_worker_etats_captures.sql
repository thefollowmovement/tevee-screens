CREATE TYPE "public"."job_creator_role" AS ENUM('client', 'admin', 'system');--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "created_by_role" "job_creator_role" DEFAULT 'client' NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "run_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "result_uncertain" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "last_screenshot_path" text;--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "xibo_missing_reads" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "xibo_missing_counted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "xibo_missing_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_xibo_unreachable_active_idx" ON "alerts" USING btree ("type") WHERE "alerts"."type" = 'xibo_unreachable' AND NOT "alerts"."resolved";--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_screenshot_active_idx" ON "jobs" USING btree (coalesce("client_id", ''),("payload" ->> 'screenId')) WHERE "jobs"."type" = 'screenshot' AND "jobs"."status" IN ('pending', 'running', 'waiting');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("type" IN ('prepare_screen', 'upload_media', 'publish', 'sync_campaign', 'express_broadcast', 'sync', 'reconcile', 'screenshot'));