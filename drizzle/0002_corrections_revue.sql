ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_times_check";--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_idx" ON "users" USING btree (lower("email"));--> statement-breakpoint
ALTER TABLE "screens" ADD CONSTRAINT "screens_xibo_display_group_id_unique" UNIQUE("xibo_display_group_id");--> statement-breakpoint
ALTER TABLE "screens" ADD CONSTRAINT "screens_xibo_playlist_id_unique" UNIQUE("xibo_playlist_id");--> statement-breakpoint
ALTER TABLE "screens" ADD CONSTRAINT "screens_xibo_layout_id_unique" UNIQUE("xibo_layout_id");--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_times_check" CHECK (("all_day" AND "start_time" IS NULL AND "end_time" IS NULL) OR (NOT "all_day" AND "start_time" IS NOT NULL AND "end_time" IS NOT NULL AND "start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND ("end_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR "end_time" = '24:00')));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("type" IN ('prepare_screen', 'upload_media', 'publish', 'sync_campaign', 'express_broadcast', 'sync', 'reconcile'));