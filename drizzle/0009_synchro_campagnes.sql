ALTER TABLE "campaigns" ADD COLUMN "deleting_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "xibo_campaign_id" integer;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "xibo_layout_ids" integer[] DEFAULT '{}'::integer[] NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "xibo_content_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_campaign_active_idx" ON "jobs" USING btree (coalesce("client_id", ''),("payload" ->> 'campaignId')) WHERE "jobs"."type" = 'sync_campaign' AND "jobs"."status" IN ('pending', 'running', 'waiting');