ALTER TABLE "screens" ADD COLUMN "published_items" jsonb;--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_publish_active_idx" ON "jobs" USING btree (("payload" ->> 'screenId')) WHERE "jobs"."type" = 'publish' AND "jobs"."status" IN ('pending', 'running', 'waiting');